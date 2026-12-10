import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import { Link } from "wouter";
import {
  ArrowCounterClockwise,
  Lightbulb,
  WarningCircle,
  WarningOctagon,
  X,
} from "@phosphor-icons/react";
import type { Booking, CardWithPerks, Person } from "../api/types.js";
import {
  LINT_SEVERITIES,
  lintTrip,
  type LintFinding,
  type LintSeverity,
  type LintTab,
} from "../lib/trip-linter.js";
import {
  defaultDismissalStorage,
  loadDismissed,
  saveDismissed,
  type DismissalStorage,
} from "./lint-dismissals.js";

/**
 * The Trip Linter panel (#86), grown out of the old passport-only banner.
 *
 * It sits above the tabs for the same reason the passport warning did: a
 * double-booked traveller or a car collected before the plane lands is
 * trip-level news, wrong in the day view, the costs and the checklist alike.
 *
 * The checks themselves live in lib/trip-linter (pure, unit-tested); this
 * component only groups, dismisses and links.
 *
 * `role="status"` sits on the summary line only, not the whole panel: this
 * is a standing condition present on first render, so `alert` would
 * interrupt a screen reader on every page load — and a live region wrapped
 * around buttons would re-announce every row when one is dismissed.
 */

const GROUP: Record<
  LintSeverity,
  { title: string; one: string; many: string; tag: string; Icon: typeof WarningCircle }
> = {
  error: {
    title: "Conflicts",
    one: "conflict",
    many: "conflicts",
    tag: "lint-tag-error",
    Icon: WarningOctagon,
  },
  gap: { title: "Gaps", one: "gap", many: "gaps", tag: "lint-tag-gap", Icon: WarningCircle },
  tip: { title: "Tips", one: "tip", many: "tips", tag: "lint-tag-tip", Icon: Lightbulb },
};

function count(n: number, severity: LintSeverity): string {
  return `${n} ${n === 1 ? GROUP[severity].one : GROUP[severity].many}`;
}

export function TripWarnings({
  trip,
  travelers,
  bookings = [],
  people,
  cards,
  today,
  onFocusBooking,
  onOpenTab,
  storage = defaultDismissalStorage(),
}: {
  trip: { id: string; startsOn: string | null; endsOn: string | null };
  /** trip_person — who is on this trip. */
  travelers: Person[];
  bookings?: Booking[];
  /** All household people, so a booking's off-roster person can be named. */
  people?: Person[];
  /** Household cards; perk tips are skipped until they arrive. */
  cards?: CardWithPerks[];
  today: string;
  onFocusBooking?: (bookingId: string) => void;
  onOpenTab?: (tab: LintTab) => void;
  storage?: DismissalStorage | null;
}) {
  const headingId = useId();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [dismissed, setDismissed] = useState<string[]>(() => loadDismissed(trip.id, storage));
  const [showDismissed, setShowDismissed] = useState(false);

  // Navigating between trips reuses this component; each trip has its own set.
  const loadedFor = useRef(trip.id);
  useEffect(() => {
    if (loadedFor.current === trip.id) return;
    loadedFor.current = trip.id;
    setDismissed(loadDismissed(trip.id, storage));
    setShowDismissed(false);
  }, [trip.id, storage]);

  const findings = useMemo(
    () => lintTrip({ trip, bookings, travelers, people, cards, today }),
    [trip, bookings, travelers, people, cards, today],
  );

  const dismissedSet = new Set(dismissed);
  const active = findings.filter((f) => !dismissedSet.has(f.id));
  const hidden = findings.filter((f) => dismissedSet.has(f.id));

  if (findings.length === 0) return null;

  function update(next: string[]) {
    setDismissed(next);
    saveDismissed(trip.id, next, storage);
    // The row that held focus is about to unmount; park focus on the panel
    // heading so keyboard users are not dropped back at <body>.
    headingRef.current?.focus();
  }

  const dismiss = (id: string) => update([...dismissed, id]);
  const restore = (id: string) => update(dismissed.filter((d) => d !== id));
  const restoreAll = () => {
    const visible = new Set(findings.map((f) => f.id));
    update(dismissed.filter((d) => !visible.has(d)));
    setShowDismissed(false);
  };

  const bySeverity = LINT_SEVERITIES.map((severity) => ({
    severity,
    rows: active.filter((f) => f.severity === severity),
  })).filter((g) => g.rows.length > 0);

  return (
    <section className="card trip-linter" aria-labelledby={headingId} data-testid="trip-linter">
      <div className="linter-head">
        <div className="linter-title-group">
          <span className="card-kicker linter-kicker" aria-hidden="true">
            Trip linter
          </span>
          <h3 id={headingId} ref={headingRef} tabIndex={-1} className="linter-title">
            Trip check
          </h3>
        </div>
        <div role="status" className="linter-summary">
          {bySeverity.length === 0 ? (
            <span className="text-muted">All clear — {hidden.length} dismissed</span>
          ) : (
            bySeverity.map(({ severity, rows }) => (
              <span key={severity} className={`tag ${GROUP[severity].tag}`}>
                {count(rows.length, severity)}
              </span>
            ))
          )}
        </div>
        {hidden.length > 0 && (
          <button
            type="button"
            className="btn btn-ghost btn-sm linter-toggle"
            aria-expanded={showDismissed}
            onClick={() => setShowDismissed((v) => !v)}
          >
            {showDismissed ? "Hide" : "Show"} dismissed ({hidden.length})
          </button>
        )}
      </div>

      {bySeverity.map(({ severity, rows }) => (
        <FindingGroup key={severity} severity={severity}>
          {rows.map((f) => (
            <FindingRow
              key={f.id}
              finding={f}
              onFocusBooking={onFocusBooking}
              onOpenTab={onOpenTab}
              control={
                <button
                  type="button"
                  className="btn btn-ghost btn-sm"
                  aria-label={`Dismiss: ${f.message}`}
                  onClick={() => dismiss(f.id)}
                >
                  <X size={12} /> Dismiss
                </button>
              }
            />
          ))}
        </FindingGroup>
      ))}

      {showDismissed && hidden.length > 0 && (
        // biome-ignore lint/a11y/useSemanticElements: non-form ARIA group container
        <div className="linter-group linter-dismissed" role="group" aria-label="Dismissed checks">
          <div className="linter-group-head">
            <h4 className="linter-group-title">Dismissed</h4>
            {hidden.length > 1 && (
              <button type="button" className="btn btn-ghost btn-sm" onClick={restoreAll}>
                Restore all
              </button>
            )}
          </div>
          <ul className="linter-list">
            {hidden.map((f) => (
              <FindingRow
                key={f.id}
                finding={f}
                muted
                control={
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    aria-label={`Restore: ${f.message}`}
                    onClick={() => restore(f.id)}
                  >
                    <ArrowCounterClockwise size={12} /> Restore
                  </button>
                }
              />
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function FindingGroup({ severity, children }: { severity: LintSeverity; children: ReactNode }) {
  const id = useId();
  return (
    // biome-ignore lint/a11y/useSemanticElements: non-form ARIA group container
    <div className={`linter-group sev-${severity}`} role="group" aria-labelledby={id}>
      <h4 id={id} className="linter-group-title">
        {GROUP[severity].title}
      </h4>
      <ul className="linter-list">{children}</ul>
    </div>
  );
}

function FindingRow({
  finding,
  control,
  muted = false,
  onFocusBooking,
  onOpenTab,
}: {
  finding: LintFinding;
  control: ReactNode;
  muted?: boolean;
  onFocusBooking?: (bookingId: string) => void;
  onOpenTab?: (tab: LintTab) => void;
}) {
  const { Icon, tag } = GROUP[finding.severity];
  return (
    <li
      className={`linter-row sev-${finding.severity}${muted ? " is-dismissed" : ""}`}
      data-lint-code={finding.code}
    >
      <span className={`tag ${muted ? "tag-neutral" : tag}`}>
        <Icon size={12} aria-hidden="true" /> {finding.label}
      </span>
      <span className="linter-message">{finding.message}</span>
      <span className="linter-actions">
        {!muted && (
          <FindingAction finding={finding} onFocusBooking={onFocusBooking} onOpenTab={onOpenTab} />
        )}
        {control}
      </span>
    </li>
  );
}

function FindingAction({
  finding,
  onFocusBooking,
  onOpenTab,
}: {
  finding: LintFinding;
  onFocusBooking?: (bookingId: string) => void;
  onOpenTab?: (tab: LintTab) => void;
}) {
  const action = finding.action;
  if (!action) return null;
  switch (action.type) {
    case "booking":
      if (!onFocusBooking) return null;
      return (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => onFocusBooking(action.bookingId)}
        >
          {action.label}
        </button>
      );
    case "tab":
      if (!onOpenTab) return null;
      return (
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          onClick={() => onOpenTab(action.tab)}
        >
          {action.label}
        </button>
      );
    case "route":
      return (
        <Link href={action.href} className="btn btn-secondary btn-sm">
          {action.label}
        </Link>
      );
  }
}
