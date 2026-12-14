import { useId, useState, type FormEvent } from "react";
import type { api as defaultApi } from "../api/client.js";
import type { ChecklistItem, Person, Trip } from "../api/types.js";
import { errorMessage } from "../lib/errors.js";
import { Dialog } from "./Dialog.js";

type ChecklistTaskDialogBaseProps = {
  people: Person[];
  api: typeof defaultApi;
  onSaved: (item: ChecklistItem) => void;
  onClose: () => void;
};

export type ChecklistTaskDialogProps = ChecklistTaskDialogBaseProps &
  (
    | { item: ChecklistItem; tripId?: string; trips?: never }
    | { item?: undefined; tripId: string; trips?: never }
    | { item?: undefined; trips: Trip[]; tripId?: never }
  );

/**
 * Shared create/edit checklist task dialog used by both pages/Checklist.tsx
 * (with a trip selector when adding) and trip/ChecklistTab.tsx (bound to a
 * fixed tripId).
 */
export function ChecklistTaskDialog({
  item,
  tripId,
  trips,
  people,
  api,
  onSaved,
  onClose,
}: ChecklistTaskDialogProps) {
  const idPrefix = useId();
  const tripInputId = `${idPrefix}-trip`;
  const labelInputId = `${idPrefix}-label`;
  const personInputId = `${idPrefix}-person`;
  const dueInputId = `${idPrefix}-due`;

  const showTripSelect = !item && trips !== undefined;
  const [selectedTripId, setSelectedTripId] = useState(tripId ?? trips?.[0]?.id ?? "");
  const [label, setLabel] = useState(item?.label ?? "");
  const [personId, setPersonId] = useState(item?.personId ?? "");
  const [dueOn, setDueOn] = useState(item?.dueOn ?? "");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(event: FormEvent) {
    event.preventDefault();
    const effectiveTripId = tripId ?? selectedTripId;
    if (!item && effectiveTripId === "") {
      setError("A trip is required.");
      return;
    }
    const trimmed = label.trim();
    if (trimmed === "") {
      setError("A label is required.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const saved = item
        ? await api.checklist.update(item.id, {
            label: trimmed,
            personId: personId === "" ? null : personId,
            dueOn: dueOn === "" ? null : dueOn,
          })
        : await api.checklist.create({
            tripId: effectiveTripId,
            label: trimmed,
            ...(personId === "" ? {} : { personId }),
            ...(dueOn === "" ? {} : { dueOn }),
          });
      onSaved(saved);
    } catch (err) {
      // Keep whatever the operator typed -- don't blow away their input on a
      // rejected write. Same rule TripForm/PersonForm follow.
      setError(errorMessage(err));
      setBusy(false);
    }
  }

  return (
    <Dialog title={item ? "Edit task" : "Add task"} onClose={onClose}>
      <form onSubmit={submit} style={{ display: "grid", gap: 14 }}>
        {error && (
          <p className="warning" role="alert" style={{ margin: 0 }}>
            {error}
          </p>
        )}

        {showTripSelect && (
          <div className="field">
            <label htmlFor={tripInputId}>Trip</label>
            <select
              id={tripInputId}
              className="input"
              value={selectedTripId}
              onChange={(e) => setSelectedTripId(e.target.value)}
            >
              {trips.length === 0 && <option value="">No trips</option>}
              {trips.map((t) => (
                <option key={t.id} value={t.id}>
                  {t.title}
                </option>
              ))}
            </select>
          </div>
        )}

        <div className="field">
          <label htmlFor={labelInputId}>Label</label>
          <input
            id={labelInputId}
            className="input"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
          />
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 12 }}>
          <div className="field">
            <label htmlFor={personInputId}>Assignee</label>
            <select
              id={personInputId}
              className="input"
              value={personId}
              onChange={(e) => setPersonId(e.target.value)}
            >
              <option value="">Everyone</option>
              {people.map((p) => (
                <option key={p.id} value={p.id}>
                  {p.displayName}
                </option>
              ))}
            </select>
          </div>
          <div className="field">
            <label htmlFor={dueInputId}>Due on</label>
            <input
              id={dueInputId}
              className="input"
              type="date"
              value={dueOn}
              onChange={(e) => setDueOn(e.target.value)}
            />
          </div>
        </div>

        <div className="dialog-actions">
          <button type="button" className="btn btn-secondary" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="btn btn-primary" disabled={busy}>
            Save task
          </button>
        </div>
      </form>
    </Dialog>
  );
}
