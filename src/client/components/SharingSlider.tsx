import { useState } from "react";
import type { api as defaultApi } from "../api/client.js";
import type { Booking, Sharing } from "../api/types.js";
import { errorMessage } from "../lib/errors.js";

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
  showConfirmation = true,
  compact = false,
}: {
  value: Sharing;
  onChange: (next: Sharing) => void;
  householdName: string;
  disabled?: boolean;
  /** Decision options have no confirmation number. */
  showConfirmation?: boolean;
  compact?: boolean;
}) {
  const shared = value.visibility === "shared";
  const set = (next: Partial<Sharing>) => {
    const merged = { ...value, ...next };
    onChange(
      merged.visibility === "private"
        ? { visibility: "private", shareCost: false, shareConfirmation: false }
        : merged,
    );
  };
  const label = shared ? "Shared · Everyone on trip" : `Private · Only ${householdName}`;
  return (
    <div className={`sharing-slider${compact ? " sharing-slider-compact" : ""}`}>
      <button
        type="button"
        role="switch"
        aria-checked={shared}
        aria-label={`Visibility: ${label}`}
        className={`sharing-switch${shared ? " is-shared" : ""}`}
        disabled={disabled}
        onClick={() => set({ visibility: shared ? "private" : "shared" })}
      >
        <span className="sharing-track" aria-hidden="true">
          <span className="sharing-thumb" />
        </span>
        <span className="sharing-label">{label}</span>
      </button>
      <span className="sharing-options">
        <label className={!shared || disabled ? "is-disabled" : undefined}>
          <input
            type="checkbox"
            checked={shared && value.shareCost}
            disabled={!shared || disabled}
            onChange={(event) => set({ shareCost: event.target.checked })}
          />{" "}
          Share cost
        </label>
        {showConfirmation && (
          <label className={!shared || disabled ? "is-disabled" : undefined}>
            <input
              type="checkbox"
              checked={shared && value.shareConfirmation}
              disabled={!shared || disabled}
              onChange={(event) => set({ shareConfirmation: event.target.checked })}
            />{" "}
            Share confirmation #
          </label>
        )}
      </span>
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
}: {
  booking: Booking;
  api: Pick<typeof defaultApi, "bookings">;
  householdName: string;
  canWrite: boolean;
  onChanged?: () => void;
}) {
  const [value, setValue] = useState<Sharing>({
    visibility: booking.visibility ?? "private",
    shareCost: booking.shareCost ?? false,
    shareConfirmation: booking.shareConfirmation ?? false,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  if (booking.ownedByViewer === false) {
    return (
      <span className="tag tag-neutral shared-owner-tag">
        Shared by {booking.ownerHouseholdName ?? "another household"}
      </span>
    );
  }
  if (!canWrite) return null;

  async function save(next: Sharing) {
    const previous = value;
    setValue(next);
    setBusy(true);
    setError(null);
    try {
      await api.bookings.setSharing(booking.id, next);
      onChanged?.();
    } catch (err) {
      setValue(previous);
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <span onClick={(event) => event.stopPropagation()} style={{ display: "grid", gap: 4 }}>
      <SharingSlider
        compact
        householdName={householdName}
        value={value}
        disabled={busy}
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
