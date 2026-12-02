import { useEffect, useState } from "react";
import { Link } from "wouter";
import { Timer } from "@phosphor-icons/react";
import { api as defaultApi } from "../api/client.js";
import {
  countdownText,
  countdownTone,
  formatDeadline,
  REFUNDABILITY_LABELS,
  reminderDueOn,
  reminderLabel,
} from "../lib/cancellation.js";
import type { RadarEntry } from "../lib/cancellation.js";
import { errorMessage } from "../lib/errors.js";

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
 * Reminders already on a trip's checklist are recognized by their label (the
 * label names the booking and the exact deadline, so a moved deadline earns a
 * fresh reminder), and the button becomes a quiet "Reminder added" rather
 * than offering to add a duplicate.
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

  const entryKey = entries.map((e) => `${e.booking.id}@${e.booking.cancelBy}`).join(",");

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
          const labels = new Set(items.map((item) => item.label));
          setAdded(
            new Set(
              entries
                .filter((e) => labels.has(reminderLabel(e.booking)))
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
      });
      setAdded((prev) => new Set([...prev, booking.id]));
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(null);
    }
  }

  return (
    <section className="card cancel-radar" aria-labelledby="cancel-radar-title">
      <div className="cancel-radar-head">
        <Timer size={16} aria-hidden="true" />
        <h6 id="cancel-radar-title" className="card-kicker" style={{ margin: 0 }}>
          Free-cancellation radar
        </h6>
        <span className="cancel-radar-note">Deadlines in the next 14 days</span>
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
          return (
            <li key={booking.id} className="cancel-radar-row" data-testid="cancel-radar-row">
              <span
                className={`tag cancel-countdown cancel-countdown-${tone}`}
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
                  <span className="tag tag-neutral">Reminder added</span>
                ) : (
                  <button
                    type="button"
                    className="btn btn-ghost"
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
