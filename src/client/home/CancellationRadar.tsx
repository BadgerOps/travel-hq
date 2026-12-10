import { useEffect, useState } from "react";
import { Link } from "wouter";
import { Check, Timer } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import {
  cancelReminderKey,
  countdownText,
  countdownTone,
  formatDeadline,
  REFUNDABILITY_LABELS,
  reminderDueOn,
  reminderLabel,
} from "../lib/cancellation.js";
import type { RadarEntry } from "../lib/cancellation.js";
import { errorMessage } from "../lib/errors.js";
import { useAnnounce } from "../components/LiveAnnouncer.js";

type Api = typeof defaultApi;

/**
 * The Free-Cancellation Radar (#87): every booking whose free-cancellation
 * window closes in the next two weeks, soonest first, each with a countdown
 * badge and a one-click "decide by" checklist reminder due 48 hours before
 * the deadline.
 *
 * Renders nothing when nothing is on the radar — an empty strip on every
 * Home load would teach people to ignore it.
 *
 * Reminders are recognized by their server-assigned dedupe key — booking id
 * plus exact deadline instant — never by label: two bookings can share a
 * title and a formatted deadline, even on different trips. A moved deadline
 * earns a fresh reminder. The server enforces the key atomically, so a second
 * tab or another family member pressing the same button gets the existing
 * item back rather than a duplicate.
 */
export function CancellationRadar({
  entries,
  api = defaultApi,
  today,
  canWrite,
}: {
  entries: RadarEntry[];
  api?: Api;
  today: string;
  canWrite: boolean;
}) {
  const [added, setAdded] = useState<Set<string>>(() => new Set());
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const announce = useAnnounce();

  const entryKey = entries.map((e) => `${e.booking.id}@${e.booking.cancelBy}`).join(",");

  // biome-ignore lint/correctness/useExhaustiveDependencies: entryKey captures everything about entries that this effect reads
  useEffect(() => {
    if (entries.length === 0) return;
    let cancelled = false;
    // Best effort: a checklist hiccup only costs the duplicate check, never
    // the radar itself.
    Promise.resolve()
      .then(() => api.checklist.list())
      .then(
        (items) => {
          if (cancelled) return;
          const keys = new Set(items.map((item) => item.dedupeKey).filter(Boolean));
          setAdded(
            new Set(
              entries
                .filter((e) => keys.has(cancelReminderKey(e.booking.id, e.booking.cancelBy!)))
                .map((e) => e.booking.id),
            ),
          );
        },
        () => {},
      );
    return () => {
      cancelled = true;
    };
    // entryKey captures everything about `entries` this effect reads.
  }, [api, entryKey]);

  if (entries.length === 0) return null;

  async function addReminder(entry: RadarEntry) {
    const { booking, trip } = entry;
    if (!booking.cancelBy || !booking.cancelByTz) return;
    setBusy(booking.id);
    setError(null);
    try {
      await api.checklist.create({
        tripId: trip.id,
        label: reminderLabel(booking),
        dueOn: reminderDueOn(booking.cancelBy, booking.cancelByTz, today),
        cancelReminderBookingId: booking.id,
        // The deadline this card is showing. If someone moved it since the
        // dashboard loaded, the server answers 409 (shown below) instead of
        // filing a reminder for a deadline that no longer exists. The due
        // date is re-derived server-side from the stored deadline either way.
        expectedCancelBy: booking.cancelBy,
      });
      setAdded((prev) => new Set([...prev, booking.id]));
      announce(`48-hour checklist reminder added for ${booking.title}.`);
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const count = entries.length;
  return (
    <section className="radar-strip cancel-radar" aria-labelledby="cancel-radar-title">
      <div className="cancel-radar-head">
        <div className="cancel-radar-heading">
          <h2 id="cancel-radar-title" className="card-kicker cancel-radar-kicker">
            <Timer size={13} aria-hidden="true" /> Free-cancellation radar
          </h2>
          <span className="cancel-radar-note">Deadlines in the next 14 days</span>
        </div>
        <span className="tag tag-warn cancel-radar-count">
          {count} active cutoff{count === 1 ? "" : "s"}
        </span>
      </div>
      {error && (
        <p className="warning" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
      )}
      <ul className="cancel-radar-list">
        {entries.map((entry) => {
          const { booking, trip, msLeft } = entry;
          const tone = countdownTone(msLeft);
          // The mockup's urgency split: red inside three days, amber after.
          const urgency = msLeft <= 3 * 86_400_000 ? "tag-danger" : "tag-warn";
          return (
            <li
              key={booking.id}
              className="radar-item cancel-radar-row"
              data-testid="cancel-radar-row"
            >
              <span
                role="status"
                className={`tag ${urgency} cancel-countdown cancel-countdown-${tone}`}
                aria-label={`${countdownText(msLeft)} to cancel ${booking.title}`}
              >
                {countdownText(msLeft)}
              </span>
              <div className="cancel-radar-main">
                <Link href={`/trips/${trip.id}`} className="cancel-radar-title">
                  {booking.title}
                </Link>
                <div className="cancel-radar-sub">
                  {trip.title} · free cancellation ends{" "}
                  {formatDeadline(booking.cancelBy!, booking.cancelByTz!)}
                  {booking.refundability && ` · ${REFUNDABILITY_LABELS[booking.refundability]}`}
                </div>
              </div>
              {canWrite &&
                (added.has(booking.id) ? (
                  <span className="tag tag-ok cancel-radar-added">
                    <Check size={12} weight="bold" aria-hidden="true" /> Reminder added
                  </span>
                ) : (
                  <button
                    type="button"
                    className="btn btn-primary btn-sm"
                    disabled={busy === booking.id}
                    aria-label={`Add 48h checklist reminder for ${booking.title}`}
                    onClick={() => void addReminder(entry)}
                  >
                    + Add 48h checklist reminder
                  </button>
                ))}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
