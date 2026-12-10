import { useCallback, useEffect, useState } from "react";
import type { CSSProperties } from "react";
import { Plus, Tray } from "@phosphor-icons/react";
import { Link } from "wouter";
import { api as defaultApi, ApiError } from "../api/client.js";
import { useCanWrite } from "../api/identity.js";
import type { ImportReviewResult, PendingImportDraft, Trip } from "../api/types.js";
import { errorMessage, isOfflineError } from "../lib/errors.js";
import { useIsOffline } from "../lib/connectivity.js";
import { CreateImportedTripDialog } from "./CreateImportedTripDialog.js";
import { DuplicateNotice } from "./DuplicateNotice.js";

export function PendingImportCard({
  api = defaultApi,
  existingTrips,
  onTripCreated,
  style,
}: {
  api?: typeof defaultApi;
  /**
   * Parent-owned trip data avoids a duplicate /api/trips request on Home and
   * Trips. `null` means the parent is still loading; `undefined` keeps this
   * component standalone for other callers.
   */
  existingTrips?: Trip[] | null;
  onTripCreated?: (trip: Trip) => void;
  style?: CSSProperties;
}) {
  const canWrite = useCanWrite();
  const offline = useIsOffline();
  const [drafts, setDrafts] = useState<PendingImportDraft[] | null>(null);
  const [trips, setTrips] = useState<Trip[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [tripId, setTripId] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  /** Set by a 409, so "Import anyway" can repeat the same selection. */
  const [conflicted, setConflicted] = useState(false);

  const hasExternalTrips = existingTrips !== undefined;

  const load = useCallback(
    async (signal?: AbortSignal) => {
      setError(null);
      try {
        const [pendingResult, tripsResult] = await Promise.allSettled([
          api.imports.pending(),
          !hasExternalTrips ? api.trips.list() : Promise.resolve([]),
        ]);
        if (pendingResult.status === "rejected") throw pendingResult.reason;
        if (!signal?.aborted) {
          setDrafts(pendingResult.value);
          if (!hasExternalTrips) {
            setTrips(
              tripsResult.status === "fulfilled"
                ? tripsResult.value.filter((trip) => trip.status !== "cancelled")
                : [],
            );
          }
        }
      } catch (err) {
        if (!signal?.aborted) {
          if (isOfflineError(err)) setError(null);
          else setError(errorMessage(err));
        }
      }
    },
    [api, hasExternalTrips],
  );

  useEffect(() => {
    if (!canWrite) return;
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [canWrite, load]);

  if (!canWrite || offline) return null;
  if (drafts === null) {
    return error ? (
      <article className="card" style={{ alignItems: "flex-start" }}>
        <span className="card-title">Pending imports unavailable</span>
        <p className="warning" role="alert" style={{ margin: 0 }}>
          {error}
        </p>
        <button type="button" className="btn btn-secondary" onClick={() => void load()}>
          Try again
        </button>
      </article>
    ) : null;
  }
  if (drafts.length === 0) return null;

  const availableTrips = (existingTrips ?? trips).filter((trip) => trip.status !== "cancelled");
  const selectedDrafts = drafts.filter((draft) => selected.includes(draft.id));

  function toggle(id: string) {
    setSelected((current) =>
      current.includes(id) ? current.filter((selectedId) => selectedId !== id) : [...current, id],
    );
  }

  function created(result: ImportReviewResult) {
    setDrafts(
      (current) => current?.filter((draft) => !result.acceptedDraftIds.includes(draft.id)) ?? [],
    );
    setSelected([]);
    setCreating(false);
    if (existingTrips === undefined) {
      setTrips((current) => [...current, result.trip]);
    }
    onTripCreated?.(result.trip);
  }

  async function addToTrip(allowDuplicates = false) {
    if (selected.length === 0 || tripId === "") return;
    setBusy(true);
    setError(null);
    setConflicted(false);
    try {
      const result = await api.imports.accept(selected, tripId, allowDuplicates);
      setDrafts(
        (current) => current?.filter((draft) => !result.acceptedDraftIds.includes(draft.id)) ?? [],
      );
      setSelected([]);
    } catch (err) {
      setError(errorMessage(err));
      // 409: the server is asking whether to import a copy of something the
      // household already has. The selection is untouched, so repeating it
      // with the override is one click.
      if (err instanceof ApiError && err.status === 409) setConflicted(true);
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <article
        className="card"
        data-testid="pending-import-card"
        style={{ alignItems: "stretch", gap: 12, ...style }}
      >
        <header style={{ display: "flex", alignItems: "flex-start", gap: 10 }}>
          <Tray size={20} aria-hidden="true" />
          <div>
            <span className="card-kicker">Action needed</span>
            <strong className="card-title" style={{ display: "block", marginTop: 3 }}>
              {drafts.length} pending {drafts.length === 1 ? "import" : "imports"}
            </strong>
            <p className="card-body" style={{ marginTop: 4 }}>
              Select the reservations that belong together, then create their trip.
            </p>
          </div>
        </header>

        <div
          style={{
            display: "grid",
            gap: 8,
            maxHeight: 250,
            overflowY: "auto",
          }}
        >
          {drafts.map((draft) => (
            <label
              key={draft.id}
              style={{
                display: "grid",
                gridTemplateColumns: "auto minmax(0, 1fr) auto",
                alignItems: "center",
                gap: 9,
                cursor: "pointer",
              }}
            >
              <input
                type="checkbox"
                checked={selected.includes(draft.id)}
                onChange={() => toggle(draft.id)}
                aria-label={`Select pending import ${draft.title}`}
              />
              <span style={{ minWidth: 0 }}>
                <strong style={{ display: "block", fontSize: 13 }}>{draft.title}</strong>
                <span className="card-meta">
                  {draft.source.subject || draft.source.from}
                  {draft.localStartsOn ? ` · ${formatRange(draft)}` : ""}
                </span>
                <DuplicateNotice duplicates={draft.duplicates ?? []} />
              </span>
              <span className={`tag ${draft.suggestedTrip ? "tag-accent" : "tag-neutral"}`}>
                {draft.suggestedTrip ? `Matches ${draft.suggestedTrip.title}` : "Needs trip"}
              </span>
            </label>
          ))}
        </div>

        <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
          {error && (
            <p className="warning" role="alert" style={{ flexBasis: "100%", margin: 0 }}>
              {error}
              {conflicted && (
                <button
                  type="button"
                  className="btn btn-ghost"
                  style={{ marginLeft: 8 }}
                  disabled={busy}
                  onClick={() => void addToTrip(true)}
                >
                  Import anyway
                </button>
              )}
            </p>
          )}
          <button
            type="button"
            className="btn btn-primary"
            disabled={selected.length === 0}
            onClick={() => setCreating(true)}
          >
            <Plus size={14} />
            Create trip from selected
          </button>
          {availableTrips.length > 0 && (
            <>
              <label className="field" style={{ minWidth: 180 }}>
                <span className="card-meta">Existing trip</span>
                <select
                  className="input"
                  aria-label="Existing trip for selected imports"
                  value={tripId}
                  onChange={(event) => setTripId(event.target.value)}
                >
                  <option value="">Choose a trip</option>
                  {availableTrips.map((trip) => (
                    <option key={trip.id} value={trip.id}>
                      {trip.title}
                    </option>
                  ))}
                </select>
              </label>
              <button
                type="button"
                className="btn btn-secondary"
                disabled={busy || selected.length === 0 || tripId === ""}
                onClick={() => void addToTrip()}
              >
                Add to trip
              </button>
            </>
          )}
          <Link href="/import" className="btn btn-ghost">
            Review all imports
          </Link>
          <span className="card-meta" style={{ marginLeft: "auto" }}>
            {selected.length} selected
          </span>
        </div>
      </article>

      {creating && (
        <CreateImportedTripDialog
          api={api}
          drafts={selectedDrafts}
          onCreated={created}
          onClose={() => setCreating(false)}
        />
      )}
    </>
  );
}

function formatRange(draft: PendingImportDraft): string {
  return draft.localEndsOn && draft.localEndsOn !== draft.localStartsOn
    ? `${draft.localStartsOn} – ${draft.localEndsOn}`
    : (draft.localStartsOn ?? "");
}
